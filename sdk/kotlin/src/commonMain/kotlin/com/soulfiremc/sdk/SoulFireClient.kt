package com.soulfiremc.sdk

import com.soulfiremc.grpc.generated.EmailCodeRequest
import com.soulfiremc.grpc.generated.InstanceCreateRequest
import com.soulfiremc.grpc.generated.InstanceCreateResponse
import com.soulfiremc.grpc.generated.InstanceGetOrCreateRequest
import com.soulfiremc.grpc.generated.InstanceGetOrCreateResponse
import com.soulfiremc.grpc.generated.InstanceListRequest
import com.soulfiremc.grpc.generated.InstanceListResponse
import com.soulfiremc.grpc.generated.LoginRequest
import com.soulfiremc.grpc.generated.NextAuthFlowResponse
import com.soulfiremc.grpc.generated.PluginApiDescriptor
import com.soulfiremc.grpc.generated.RequiredPlugin
import com.soulfiremc.grpc.generated.SdkHandshakeRequest
import com.soulfiremc.grpc.generated.SdkHandshakeResponse
import com.soulfiremc.grpc.generated.SdkIdentity
import io.ktor.client.HttpClient
import kotlin.concurrent.Volatile
import kotlin.time.Duration

/**
 * How to reach an existing SoulFire server.
 *
 * @property baseUrl SoulFire server URL with its scheme, such as `http://localhost:38765`.
 *   This is not the Minecraft server address.
 * @property token Bearer token. Omit it for a server without authentication.
 * @property tokenProvider Called before each request instead of using [token].
 * @property defaultTimeout Timeout of each request that returns one response. Streams have no timeout.
 * @property requiredCapabilities Capabilities that the server must offer.
 * @property requiredPlugins Plugins that the server must have, with optional version ranges.
 * @property httpClient Ktor client to send requests with. By default, the SDK
 *   creates one with the platform's engine and closes it in [SoulFireClient.close].
 */
public data class SoulFireOptions(
  public val baseUrl: String,
  public val token: String? = null,
  public val tokenProvider: (suspend () -> String?)? = null,
  public val defaultTimeout: Duration? = null,
  public val requiredCapabilities: List<String> = emptyList(),
  public val requiredPlugins: List<RequiredPlugin> = emptyList(),
  public val httpClient: HttpClient? = null,
)

/**
 * A connection to a SoulFire server.
 *
 * [connect] checks that the server supports this SDK. Close the client when
 * done, or use [SoulFireClient.connect] with a block, to release the HTTP client.
 * Projects and bots stay on the server after the client closes.
 */
public class SoulFireClient private constructor(options: SoulFireOptions) : AutoCloseable {
  private val http: HttpClient = options.httpClient ?: HttpClient()
  private val ownsHttp = options.httpClient == null
  private val tokenProvider = options.tokenProvider

  @Volatile
  private var token: String? = options.token

  @Volatile
  private var connection: ConnectionMetadata? = null

  internal val rpc: SoulFireRpc =
    SoulFireRpc(http, options.baseUrl, { tokenProvider?.invoke() ?: token }, options.defaultTimeout)

  public companion object {
    /**
     * Connects to an existing server and checks that it supports this SDK, its
     * required capabilities, and its required plugins.
     */
    public suspend fun connect(options: SoulFireOptions): SoulFireClient {
      val client = unauthenticated(options)
      try {
        client.handshake(options)
      } catch (exception: Throwable) {
        client.close()
        throw exception
      }
      return client
    }

    /** Connects, runs [block], and closes the client. */
    public suspend fun <T> connect(options: SoulFireOptions, block: suspend (SoulFireClient) -> T): T =
      connect(options).use { block(it) }

    /**
     * Creates a client without the handshake, to log in first with
     * [beginLogin] and [completeLogin]. Server metadata is unavailable until
     * the handshake completes.
     */
    public fun unauthenticated(options: SoulFireOptions): SoulFireClient = SoulFireClient(options)
  }

  /** Replaces the bearer token for later requests. */
  public fun setToken(token: String?) {
    this.token = token
  }

  /** What the server reported about itself. */
  public val server: ServerMetadata get() = requireConnection().server

  /** The authenticated user. */
  public val identity: SdkIdentity get() = requireConnection().identity

  /** Features that the server offers. */
  public val capabilities: CapabilitySet get() = requireConnection().capabilities

  /** Server limits by identifier. */
  public val limits: Map<String, Long> get() = requireConnection().limits

  /** Plugins installed on the server. */
  public val plugins: List<PluginApiDescriptor> get() = requireConnection().plugins

  /** Server, user, script, and log administration. */
  public val admin: SoulFireAdmin get() = SoulFireAdmin(rpc)

  /** A handle for an existing project, without a network request. */
  public fun instance(instanceId: String): SoulFireInstance = SoulFireInstance(rpc, instanceId)

  /** The projects that the user can access. */
  public suspend fun instances(): List<InstanceListResponse.Instance> =
    rpc
      .unary(
        "SoulFire.instances",
        INSTANCE_SERVICE + "ListInstances",
        InstanceListRequest(),
        InstanceListResponse.ADAPTER,
      ).instances

  /** Creates a project. */
  public suspend fun createInstance(friendlyName: String): SoulFireInstance {
    val response =
      rpc.unary(
        "SoulFire.createInstance",
        INSTANCE_SERVICE + "CreateInstance",
        InstanceCreateRequest(friendlyName = friendlyName),
        InstanceCreateResponse.ADAPTER,
      )
    return instance(response.id)
  }

  /**
   * Finds or creates a project by name. Repeated calls with the same name
   * return the same project.
   *
   * @param server Minecraft server address for the project's bots.
   */
  public suspend fun getOrCreateInstance(name: String, server: String? = null): SoulFireInstance {
    capabilities.require("instance.provisioning.v1")
    val response =
      rpc.unary(
        "SoulFire.getOrCreateInstance",
        INSTANCE_SERVICE + "GetOrCreateInstance",
        InstanceGetOrCreateRequest(name = name, server = server),
        InstanceGetOrCreateResponse.ADAPTER,
      )
    return instance(response.id)
  }

  /** Starts the email login. The server sends a code to [email]. */
  public suspend fun beginLogin(email: String): NextAuthFlowResponse =
    rpc.unary("SoulFire.beginLogin", LOGIN_SERVICE + "Login", LoginRequest(email = email), NextAuthFlowResponse.ADAPTER)

  /**
   * Completes the email login with the code from the email. On success, the
   * client uses the returned token and runs the handshake.
   */
  public suspend fun completeLogin(authFlowToken: String, code: String): NextAuthFlowResponse {
    val response =
      rpc.unary(
        "SoulFire.completeLogin",
        LOGIN_SERVICE + "EmailCode",
        EmailCodeRequest(auth_flow_token = authFlowToken, code = code),
        NextAuthFlowResponse.ADAPTER,
      )
    val success = response.success
    if (success != null) {
      setToken(success.token)
      handshake(SoulFireOptions(baseUrl = ""))
    }
    return response
  }

  /** Closes the HTTP client if the SDK created it. */
  override fun close() {
    if (ownsHttp) {
      http.close()
    }
  }

  private fun requireConnection(): ConnectionMetadata =
    connection ?: throw IllegalStateException("SoulFire connection has not completed its SDK handshake")

  private suspend fun handshake(options: SoulFireOptions) {
    val response =
      rpc.unary(
        "SoulFire.handshake",
        "soulfire.v1.SdkService/Handshake",
        SdkHandshakeRequest(
          sdk_name = "soulfire-sdk-kotlin",
          sdk_version = SDK_VERSION,
          minimum_api_version = SDK_API_VERSION,
          maximum_api_version = SDK_API_VERSION,
          required_capabilities = options.requiredCapabilities,
          required_plugins = options.requiredPlugins,
        ),
        SdkHandshakeResponse.ADAPTER,
      )
    connection = connectionMetadata(response)
  }
}

private const val INSTANCE_SERVICE = "soulfire.v1.InstanceService/"
private const val LOGIN_SERVICE = "soulfire.v1.LoginService/"

/** Server, user, script, and log administration. Get it from [SoulFireClient.admin]. */
public class SoulFireAdmin internal constructor(override val rpc: SoulFireRpc) : GeneratedSoulFireAdmin()
