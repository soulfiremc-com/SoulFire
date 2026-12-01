package com.soulfiremc.sdk

import com.soulfiremc.grpc.generated.PluginApiDescriptor
import com.soulfiremc.grpc.generated.SdkApiVersion
import com.soulfiremc.grpc.generated.SdkHandshakeResponse
import com.soulfiremc.grpc.generated.SdkIdentity
import com.soulfiremc.grpc.generated.SdkTransport

/** The SDK API version that this SDK implements. */
internal val SDK_API_VERSION: SdkApiVersion = SdkApiVersion(major = 1, minor = 0, patch = 0)

/** What the server reported about itself during the handshake. */
public data class ServerMetadata(
  public val id: String,
  public val version: String,
  public val commitHash: String,
  public val branchName: String,
  public val apiVersion: SdkApiVersion,
  public val minecraftVersion: String,
  public val supportedMinecraftVersions: List<String>,
  public val transports: List<SdkTransport>,
)

/** Server features by identifier, with their revisions. */
public class CapabilitySet internal constructor(private val revisions: Map<String, Int>) {
  /** Whether the server offers [capability] at [minimumRevision] or later. */
  public fun supports(capability: String, minimumRevision: Int = 1): Boolean =
    (revisions[capability] ?: 0) >= minimumRevision

  /** Throws [SoulFireCapabilityException] unless the server offers [capability]. */
  public fun require(capability: String, minimumRevision: Int = 1) {
    if (!supports(capability, minimumRevision)) {
      throw SoulFireCapabilityException(capability)
    }
  }

  /** The revision of [capability], or null if the server does not offer it. */
  public fun revision(capability: String): Int? = revisions[capability]

  /** All capabilities with their revisions. */
  public fun entries(): Map<String, Int> = revisions
}

internal class ConnectionMetadata(
  val server: ServerMetadata,
  val identity: SdkIdentity,
  val capabilities: CapabilitySet,
  val plugins: List<PluginApiDescriptor>,
  val limits: Map<String, Long>,
)

internal fun connectionMetadata(handshake: SdkHandshakeResponse): ConnectionMetadata {
  val apiVersion = handshake.api_version
  val identity = handshake.identity
  if (apiVersion == null || identity == null) {
    throw SoulFireCompatibilityException("SoulFire returned an incomplete SDK handshake")
  }
  return ConnectionMetadata(
    server =
      ServerMetadata(
        id = handshake.server_id,
        version = handshake.soulfire_version,
        commitHash = handshake.commit_hash,
        branchName = handshake.branch_name,
        apiVersion = apiVersion,
        minecraftVersion = handshake.native_minecraft_version,
        supportedMinecraftVersions = handshake.supported_minecraft_versions,
        transports = handshake.transports,
      ),
    identity = identity,
    capabilities = CapabilitySet(handshake.capabilities.associate { it.id to it.revision }),
    plugins = handshake.plugins,
    limits = handshake.limits.associate { it.id to it.value_ },
  )
}
